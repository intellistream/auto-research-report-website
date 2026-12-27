// @vitest-environment node
// Use WORKBENCH_OUT with the same sealed build as the reader delivery suite.
import { openReader } from "../../scripts/tests/reader-fixture.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { Browser, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";
import { skillRunArtifactFixture, skillRunCompletedFixture, researchArtifactsFixture, readableManifestFixture } from "./workbench-skill-runs-fixtures";

function originalPagePdf() {
  const stream = "BT /F1 18 Tf 20 150 Td (Synthetic original page) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let pdf = "%PDF-1.4\n"; const offsets = [0];
  objects.forEach((object, i) => { offsets.push(pdf.length); pdf += `${i+1} 0 obj\n${object}\nendobj\n`; });
  const start = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10,"0") + " 00000 n \n").join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

async function checkReaderLayers(page: Page, width: number, results: unknown[]) {
  const workspace = page.locator(".wb-agent-workspace"), reader = page.getByLabel("报告阅读面板", {exact:true});
  const tools = page.locator(".wb-skill-artifact:visible .wb-reading-tools");
  const details = page.getByRole("button", {name:"溯源与详情",exact:true});
  const reopen = async () => {
    if (await workspace.getAttribute("data-reader-open") !== "true") await page.getByRole("button", {name:"查看成果",exact:true}).last().click();
    await page.locator(".wb-skill-artifact:visible .wb-research-markdown").waitFor();
  };
  for (const path of ["details-content", "details-toggle", "details-reader", "导出", "原页", "章节目录", "引用段落"]) {
    await reopen();
    let trigger;
    if (path.startsWith("details")) {
      trigger = details;
      await details.focus(); await page.keyboard.press("Enter");
      expect(await details.getAttribute("aria-expanded")).toBe("true");
      if (path === "details-content") await page.getByRole("button", {name:"重新读取运行状态"}).focus();
      if (path === "details-reader") await reader.focus();
    } else {
      trigger = tools.locator("summary").filter({hasText:new RegExp("^" + path + "$")});
      await trigger.focus(); await page.keyboard.press("Enter");
      await trigger.locator("..").locator("nav a, nav button").first().focus();
    }
    await page.keyboard.press("Escape");
    expect(await workspace.getAttribute("data-reader-open")).toBe("true");
    expect(await reader.isVisible()).toBe(true);
    expect(await trigger.evaluate(node => node === document.activeElement)).toBe(true);
    if (path.startsWith("details")) expect(await details.getAttribute("aria-expanded")).toBe("false");
    else expect(await trigger.locator("..").getAttribute("open")).toBeNull();
    const firstFocus = await trigger.evaluate(node => node.tagName);
    await page.keyboard.press("Escape");
    expect(await workspace.getAttribute("data-reader-open")).toBe(width < 1280 ? "false" : "true");
    if (width < 1280) expect(await page.getByRole("textbox", {name:"消息",exact:true}).evaluate(node => node === document.activeElement)).toBe(true);
    results.push({name:"Escape layer regression",width,path,firstReaderOpen:true,firstFocus,focusReturned:true,innerClosed:true,secondReaderOpen:width >= 1280,secondComposerFocus:width < 1280});
  }
  await reopen();
  for (const input of ["mouse", "keyboard"]) for (const [from,to] of [["原页","导出"],["导出","原页"],["章节目录","引用段落"],["引用段落","章节目录"]]) {
    const open = async (label: string) => {
      const summary = tools.locator("summary").filter({hasText:new RegExp("^" + label + "$")});
      if (input === "mouse") await summary.click();
      else { await summary.focus(); await page.keyboard.press("Enter"); }
      return summary;
    };
    await open(from); const second = await open(to);
    expect(await tools.locator("details[open]").count()).toBe(1);
    expect(await tools.locator("details[open] nav:visible").count()).toBe(1);
    expect(await second.locator("..").getAttribute("open")).not.toBeNull();
    expect(await second.evaluate(node => node === document.activeElement)).toBe(true);
    const overlapArea = await tools.evaluate(root => {
      const boxes = [...root.querySelectorAll("details[open] nav")].map(node => node.getBoundingClientRect()).filter(box => box.width && box.height);
      return boxes.slice(1).reduce((sum,b) => sum + Math.max(0,Math.min(boxes[0].right,b.right)-Math.max(boxes[0].left,b.left)) * Math.max(0,Math.min(boxes[0].bottom,b.bottom)-Math.max(boxes[0].top,b.top)),0);
    });
    expect(overlapArea).toBe(0);
    results.push({name:"toolbar menu exclusion",width,input,from,to,openMenus:1,visibleMenus:1,overlapArea,newTriggerFocused:true});
    await page.keyboard.press("Escape");
    expect(await tools.locator("details[open]").count()).toBe(0);
  }
}

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("Skill panel / Chromium layout and citations", () => {
  let close: () => Promise<void>, browser: Browser, origin: string, csp: string;
  const results: unknown[] = [];
  const evidenceDir = process.env.ITEM130_EVIDENCE_DIR ?? path.join(os.tmpdir(), "item130-panel-browser");
  const stamp = "2026-12-10T00:00:00Z";
  const session = { sessionId: "s1", studyId: "p1", title: "会话 p1", memoryMode: "confirm_first", createdAt: stamp };
  const source = { ...researchArtifactsFixture.evidence[0], id: "paper", projectId: "p1", sourceKey: "local_file:paper", pinnedRevision: "v1", kind:"local_file", displayName:"Sarathi-Serve.pdf" };
  const anchor = { fileId: "paper", parseVersion: "v1", locationId: "page-123", location: { kind: "pdf", page: 123 } };
  const markdown = ["# 正文首标题", "## 核心发现", "结果[材料:paper p.123]，重复[材料:paper p.123]。未知[材料:unknown p.123] [sid]。",
    "|" + Array.from({length:12}, (_, n) => "条件" + n).join("|") + "|", "|" + "---|".repeat(12),
    "|" + "固定模型与负载，比较 SLO|".repeat(12), "## 适用范围", ...Array<string>(25).fill("完整条件与原页依据留在正文，当前测试不发送任何模型请求。")].join("\n");
  const output = { ...skillRunArtifactFixture, revision: 2, evidenceIds: [source.id], markdown };
  beforeAll(async () => {
    ({ browser, base: origin, csp, close } = await openReader());
    await mkdir(evidenceDir, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) {
      await writeFile(path.join(evidenceDir, "panel-browser-results.json"), JSON.stringify({ browser: browser.version(), csp, results }, null, 2));
    }
    await close?.();
  });
  const cases = [1011,1280,1440,390].flatMap(width => ["failed","running","completed","partial","billing"].map(state => ({ width, height: width === 1280 ? 800 : 900, state, long: false, confirmation: false })));
  cases.push(...[1011,1440].map(width => ({ width, height: 900, state: "failed", long: true, confirmation: false })));
  cases.push(...[1011,1440].map(width => ({ width, height: 900, state: "running", long: false, confirmation: true })));
  it.each(cases)("keeps $state body compact at $width px under strict CSP (257 citations: $long, confirmation: $confirmation)", async ({width,height,state,long,confirmation}) => {
    const context = await browser.newContext({ bypassCSP: false, viewport: {width,height} });
    const page = await context.newPage(), errors: string[] = [], unexpected: string[] = [], locations: string[] = [];
    page.setDefaultTimeout(5_000);
    const caseName = `${width}-${state}${long ? "-257" : confirmation ? "-confirmation" : ""}`;
    let revoked = false;
    const pages = [1,3,12], pdf = originalPagePdf();
    const currentOutput = { ...output, state: state === "completed" ? "ready" : "partial",
      markdown: long ? "# 正文首标题\n" + Array.from({length:257}, (_, i) => `依据[材料:paper p.${pages[i % pages.length]}]。`).join("") + "\n" + markdown.split("\n").slice(3).join("\n") : output.markdown };
    const currentAnchors = long ? pages.map(page => ({...anchor,locationId:"page-"+page,location:{kind:"pdf",page}})) : [anchor];
    let previews = 0, starts = 0;
    const snapshot = { ...skillRunCompletedFixture, workflowVersion: "research-v2", state: state === "billing" ? "failed" : state,
      artifacts: [{...skillRunCompletedFixture.artifacts[0],revision:2,state:currentOutput.state}, { ...skillRunCompletedFixture.artifacts[0],id:"older-note",revision:1 }], errorCode: state === "failed" ? "output_length" : state === "billing" ? "stage_timeout" : null };
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", msg => { if (/Content Security Policy|EvalError|compiling schema/i.test(msg.text())) errors.push(msg.text()); });
    await context.addInitScript(() => {
      const w = window as typeof window & { violations: string[] };
      w.violations = []; document.addEventListener("securitypolicyviolation", e => w.violations.push(e.effectiveDirective));
    });
    const chosen = new Map<string, { id: string }>();
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url()), p = url.pathname;
      const json = (value: unknown) => route.fulfill({ json: value });
      if (p === "/api/session") return json({ authenticated: true, csrf_token:"offline", expires_at:"2099-01-01T00:00:00Z", member: {
        user_id:"owner-A", username:"owner-A", display_name:"Owner", auth_provider:"local", github_id:null, github_login:null,
        is_admin:false, status:"active", authz_version:1, role:"researcher", daily_generation_limit:10, active_job_limit:2 } });
      if (p === "/api/agent/workspace") return json({ projects:[{id:"p1",name:"项目 p1",description:"",createdAt:stamp,updatedAt:stamp,reportCount:0,activeJobCount:0}], sessions:[session], nextCursor:null });
      if (p === "/api/research/studies") return json({ studies:[{id:"p1",name:"项目 p1",description:"",createdAt:stamp,updatedAt:stamp,reportCount:0,activeJobCount:0}], total:1,offset:0,limit:20 });
      if (p.endsWith("/jobs")) return json({jobs:[],total:0,offset:0,limit:20});
      if (p === "/api/agent/sessions") return json({ sessions:[session],total:1,hasMore:false });
      if (p === "/api/agent/sessions/s1") return json({...session,messages:[],turns:[]});
      if (p.endsWith("/materials")) {
        const request = route.request().method() === "PATCH" ? route.request().postDataJSON() : {};
        for (const id of request.remove ?? []) chosen.delete(id);
        for (const item of request.add ?? []) chosen.set(item.id, item);
        return json({ studyId: session.studyId, references: [...chosen.values()], pending: false });
      }
      if (p.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
      if (p.endsWith("/research-cards")) return json({sessionId:"s1",cards:[]});
      if (p.endsWith("/research-turns")) return json({items:[{...snapshot, runId:snapshot.id, artifactRefs:snapshot.artifacts, createdAt:1, summary:"离线长稿验收", nextAction: state === "failed" ? "retry" : "read",
        verification: state === "billing" ? {nextAction:"reconcile",finish:"timeout"} : undefined,
        anchors: revoked ? {} : {[output.id]:currentAnchors} }, ...(width === 1280 && state === "completed" ? [{...snapshot,id:"run-other",runId:"run-other",artifacts:[],artifactRefs:[],createdAt:0,summary:"另一项合成成果",nextAction:"read"} ] : [])].sort((a,b) => a.createdAt - b.createdAt), cursor:null,writable:true});
      if (p === "/api/agent/local-files") return json({files:[],total:0,offset:0,limit:100});
      if (p.endsWith("/limits")) return json({limits:{singleFileBytes:{pdf:1000000,txt:1000000,md:1000000,html:1000000},accountBytes:10000000,accountFiles:100},usage:{bytes:0,files:0},remaining:{bytes:10000000,files:100}});
      if (p === "/api/agent/usage") return json({ track1:{charged:0,dailyGenerationLimit:10,active:0,activeJobLimit:2,resetsAt:"2099-01-01T00:00:00Z"},track2:{configured:false,state:"unconfigured",limits:{turns:100,tokens:10000,costNusd:1000000,activeExecutions:2,activeStreams:2},used:{turns:0,tokens:0,costNusd:0,activeExecutions:0,activeStreams:0},resetsAt:"2099-01-01T00:00:00Z"} });
      if (p.endsWith("/evidence")) return json({items:revoked ? [] : [source],nextCursor:null});
      if (p.endsWith("/judgments")) return json({items:[],nextCursor:null});
      if (p.endsWith("/mechanism-matrix")) return json({projectId:"p1",items:[],nextCursor:null,evidenceSections:{}});
      if (p.endsWith("/research-materials/preview")) {
        previews++;
        const request = route.request().postDataJSON();
        const material = { ...readableManifestFixture.manifest!.materials[0], evidenceId:source.id,sourceKey:source.sourceKey,pinnedRevision:"v1",locator:{page:null,locationId:null,parseVersion:"v1",section:null} };
        const view = {...readableManifestFixture,manifest:{...readableManifestFixture.manifest!,query:request.query,materials:[material]}};
        return json({view,manifestId:view.id,revision:view.revision,scopeDigest:view.manifest.digest,estimatedMaxCalls:3,expiresAt:1234567890,
          files:[{fileId:"paper",filename:"paper.pdf",parseVersion:"v1",locationId:null,totalPages:123,textPages:123,selectedRanges:[[1,123]],visualPendingPages:[],estimatedPages:[],unreadablePages:[]}]});
      }
      if (p.endsWith("/confirm-and-start")) { starts++; return json(snapshot); }
      if (p.includes("/verification")) return json(null);
      if (p.includes("/artifacts/")) return json(p.endsWith("/older-note") ? {...output,id:"older-note",revision:1,markdown:"# 旧版报告"} : currentOutput);
      if (p.endsWith("/events")) return route.fulfill({contentType:"text/event-stream",body:""});
      if (p.endsWith("/skill-runs/run-other")) return json({...snapshot,id:"run-other",artifacts:[]});
      if (p.includes("/skill-runs/")) return json(snapshot);
      if (p.includes("/local-files/paper/reader")) return json({file:{fileId:"paper",filename:"Sarathi-Serve.pdf",format:"pdf",byteLength:1000,parseVersion:"v1",totalPages:123}});
      if (p.includes("/local-files/paper/locations/")) {
        locations.push(p);
        if (!long) return route.fulfill({status:410,json:{detail:{code:"location_unavailable"}}});
        const target = currentAnchors.find(a => p.endsWith("/" + a.locationId))!;
        return json({ segment: {...target,representation:"native",text:"Synthetic original page"} });
      }
      if (p.includes("/local-files/paper/pages/")) return route.fulfill({contentType:"application/pdf",body:pdf});
      unexpected.push(p); return route.fulfill({status:500,json:{detail:{code:"unmocked"}}});
    });
    try {
      await page.goto(origin + "/research?project=p1&session=s1");
      await page.getByRole("button", {name:"查看成果",exact:true}).last().click();
      const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown");
      await body.getByRole("heading", {name:"正文首标题",exact:true}).waitFor();
      await body.locator("button.wb-citation").first().waitFor();
      const metrics = await body.evaluate(el => {
        const heading = el.querySelector("h4,h5")!, panel = el.closest(".wb-research-tabpanel")!;
        const table = el.querySelector(".wb-paper-table")!;
        return {top:heading.getBoundingClientRect().top, overflow:document.documentElement.scrollWidth-innerWidth,
          paneOverflow:panel.scrollWidth-panel.clientWidth,bodyOverflow:el.scrollWidth-el.clientWidth,tableOverflow:table.scrollWidth-table.clientWidth};
      });
      results.push({width,height,state,long,confirmation,metrics});
      const picker = page.getByRole("combobox", {name:"切换成果"});
      expect(await picker.count()).toBe(width === 1280 && state === "completed" ? 1 : 0);
      if (await picker.count()) expect(await picker.inputValue()).toBe(snapshot.id);
      // Reading starts without scrolling and wide tables scroll within their own frame.
      const citation = body.locator("button.wb-citation").first();
      expect(await citation.textContent()).toContain("Sarathi-Serve.pdf");
      expect(await citation.evaluate(button => {
        const { left, top, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      })).toBe(true);
      expect(metrics.overflow).toBe(0); expect(metrics.paneOverflow).toBe(0); expect(metrics.bodyOverflow).toBe(0);
      expect(metrics.tableOverflow).toBeGreaterThan(0);
      expect(metrics.top).toBeLessThan(height / 2);
      if (state === "completed") {
        const rows = await page.locator('[data-header-row]:visible').evaluateAll(elements => elements.map(el => {
          const box = el.getBoundingClientRect(); return { row: el.getAttribute("data-header-row"), top: box.top, height: box.height };
        }));
        expect(rows.map(row => row.row)).toEqual(["primary", "reading"]);
        expect(rows[0].height).toBeLessThan(55);
        expect(rows[1].height).toBeLessThan(55);
        results.push({width,height,state,rows});
      }
      expect(await body.locator("button.wb-citation").count()).toBe(long ? 257 : 2);
      await page.locator(".wb-export-menu > summary:visible").click();
      if (state !== "completed") {
        expect(await page.getByRole("button",{name:"PPTX（需完整成稿）"}).isDisabled()).toBe(true);
        expect(await page.getByText(/仅完整成稿支持逐段定点修订/).count()).toBeGreaterThan(0);
      }
      if (state === "billing") {
        const warning = page.getByText("费用待核销，已禁止自动重跑", {exact:true});
        expect(await warning.count()).toBe(1);
        expect(await warning.locator("..").textContent()).toContain("实际费用暂未知");
        expect(await page.getByText("执行已停止（超时）",{exact:true}).count()).toBeGreaterThan(0);
      }
      expect(await page.getByRole("link", {name:"Markdown",exact:true}).getAttribute("href")).toContain("format=md");
      if (state === "completed") expect(await page.getByRole("link", {name:"PPTX",exact:true}).getAttribute("href")).toContain("format=pptx");
      await page.locator(".wb-export-menu > summary:visible").click();
      await page.screenshot({path:path.join(evidenceDir,`panel-${caseName}.png`)});
      expect(await page.getByRole("list",{name:"研究进度"}).count()).toBe(0);
      expect(await page.locator(".wb-chip:visible").count()).toBe(0);
      if (state === "completed" && [390,1011,1280].includes(width)) await checkReaderLayers(page,width,results);
      await page.getByRole("button",{name:"溯源与详情",exact:true}).click();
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
        }
        revoked = true;
        await page.reload();
        await page.getByRole("button",{name:"查看成果",exact:true}).click();
        await body.getByRole("heading",{name:"正文首标题"}).waitFor();
        expect(await body.locator("button.wb-citation").count()).toBe(0);
        results.push({name:"native keyboard original page",keys:["Enter","Space"],locations});
      }
      if (long) {
        for (const pageNumber of pages) {
          await body.locator("button.wb-citation").nth(pages.indexOf(pageNumber)).click();
          const canvas = page.getByLabel(`原件第 ${pageNumber} 页`, {exact:true});
          await canvas.waitFor();
          await expect.poll(() => page.getByLabel(`PDF 第 ${pageNumber} 页`, {exact:true}).getAttribute("aria-busy")).toBe("false");
          await expect.poll(() => canvas.evaluate(el => (el as HTMLCanvasElement).width)).toBeGreaterThan(0);
          expect(locations.at(-1)).toContain("/page-" + pageNumber);
          await page.screenshot({path:path.join(evidenceDir,`original-${width}-p${pageNumber}.png`)});
          await page.reload();
          await page.getByRole("button",{name:"查看成果",exact:true}).click();
          await expect.poll(() => body.locator("button.wb-citation").count()).toBe(257);
        }
        revoked = true;
        await page.reload();
        await page.getByRole("button",{name:"查看成果",exact:true}).click();
        await body.getByRole("heading",{name:"正文首标题"}).waitFor();
        expect(await body.locator("button.wb-citation").count()).toBe(0);
        results.push({name:"cold entry and refresh original page jumps",width,citations:257,pages,locations,revokedButtons:0});
      }
      if (confirmation) {
        await page.getByRole("tab",{name:"项目资料",exact:true}).click();
        await page.getByRole("checkbox",{name:/Sarathi-Serve\.pdf/}).check();
        if (width < 1280) await page.getByRole("button", {name:"关闭报告栏",exact:true}).click();
        const selectSkill = async () => {
          await page.getByRole("button",{name:"选择技能与引用",exact:true}).click();
          await page.getByRole("option",{name:"@精读论文",exact:true}).click();
        };
        await selectSkill();
        const composer = page.getByRole("textbox",{name:"消息",exact:true});
        await composer.fill("分析这篇论文");
        await page.getByRole("button",{name:"发送",exact:true}).click();
        const card = page.getByRole("region",{name:"材料确认清单",exact:true});
        await card.waitFor();
        await card.evaluate(node => {
          const state = window as typeof window & { originalCard:Element; cardRemovals:number };
          state.originalCard = node; state.cardRemovals = 0;
          new MutationObserver(records => {
            for (const record of records) for (const removed of record.removedNodes) if (removed === node || removed.contains(node)) state.cardRemovals++;
          }).observe(node.closest(".wb-nature-composer-status")!, {childList:true,subtree:true});
        });
        for (let i=0; i<3; i++) await selectSkill();
        expect(await card.evaluate(node => node === (window as typeof window & {originalCard:Element}).originalCard)).toBe(true);
        expect(await page.evaluate(() => (window as typeof window & {cardRemovals:number}).cardRemovals)).toBe(0);
        expect(previews).toBe(1); expect(starts).toBe(0);
        await page.screenshot({path:path.join(evidenceDir,`confirmation-stable-${width}.png`)});
        await composer.fill("实质改动后的问题");
        await expect.poll(() => card.count()).toBe(0);
        expect(starts).toBe(0);
        results.push({name:"semantic composer refresh keeps the same confirmation DOM",width,sameValueUpdates:3,cardRemovalsBeforeEdit:0,previews,starts,clearedAfterEdit:true});
      }
      expect(errors).toEqual([]); expect(unexpected).toEqual([]);
      expect(await page.evaluate(() => (window as typeof window & {violations:string[]}).violations)).toEqual([]);
    } catch (e) { await page.screenshot({path:path.join(evidenceDir,`panel-failure-${caseName}.png`)}); throw e; }
    finally { await context.close(); }
  }, 30_000);
});
