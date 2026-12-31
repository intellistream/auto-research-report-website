// @vitest-environment node
// Use WORKBENCH_OUT with the same sealed build as the reader delivery suite.
import { openReader } from "../../scripts/tests/reader-fixture.mjs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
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
  for (const path of ["details-content", "details-toggle", "details-reader", "原页", "章节目录", "引用段落"]) {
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
  for (const input of ["mouse", "keyboard"]) for (const [from,to] of [["原页","引用段落"],["引用段落","原页"],["章节目录","引用段落"],["引用段落","章节目录"]]) {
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

async function checkFix1(page: Page, fix: string, locations: string[], results: unknown[]) {
  const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown"), triggers = body.locator("button.wb-citation");
  const popup = page.locator(".wb-citation-popover"), first = triggers.first();
  if (fix === "keyboard") {
    const tabTo = async (index: number) => {
      // Start from the actual current focus and use trusted Tab input only.
      for (let i=0; i<60; i++) {
        await page.keyboard.press("Tab");
        if (await triggers.nth(index).evaluate(node=>node === document.activeElement)) return;
      }
      throw new Error("Tab did not reach citation " + index);
    };
    for (const [index,key,pageNumber] of [[0,"Enter",123],[1,"Space",3]] as const) {
      if (index) { await page.reload(); await page.getByRole("button",{name:"查看成果",exact:true}).last().click(); await first.waitFor(); }
      await tabTo(index); await page.keyboard.press(key);
      expect(await popup.getByRole("button",{name:"打开原文"}).evaluate(node=>node === document.activeElement)).toBe(true);
      await page.keyboard.press(key);
      await page.getByLabel(`原件第 ${pageNumber} 页`,{exact:true}).waitFor();
      await expect.poll(()=>page.getByLabel(`PDF 第 ${pageNumber} 页`,{exact:true}).getAttribute("aria-busy")).toBe("false");
      await expect.poll(()=>page.getByLabel(`原件第 ${pageNumber} 页`,{exact:true}).evaluate(node=>(node as HTMLCanvasElement).width)).toBeGreaterThan(0);
      expect(locations.at(-1)).toContain("page-"+pageNumber);
    }
    await page.reload(); await page.getByRole("button",{name:"查看成果",exact:true}).last().click(); await first.waitFor();
    await tabTo(2); await page.keyboard.press("Enter");
    expect(await popup.getByRole("button",{name:"关闭来源"}).evaluate(node=>node === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape"); expect(await triggers.nth(2).evaluate(node=>node === document.activeElement)).toBe(true);
    results.push({fix,keyboardOnly:true,pages:[123,3],pageLessFocus:true,locations}); return;
  }
  if (fix === "scroll") {
    const panel = page.locator(".wb-research-tabpanel:has(.wb-skill-runs)");
    await panel.evaluate(node=>{ const el=node as HTMLElement; el.style.height="320px";el.style.flex="none";el.style.overflow="auto"; });
    await first.click(); await popup.waitFor();
    await panel.evaluate(node=>{node.scrollTop=500;});
    await expect.poll(()=>popup.count()).toBe(0);
    expect(await panel.evaluate(node=>node.scrollTop)).toBe(500);
    expect(await first.evaluate(node=>node.getBoundingClientRect().top)).toBeLessThan(0);
    results.push({fix,scrollTop:500,popupClosed:true,noScrollBack:true}); return;
  }
  if (fix === "layers") {
    await page.evaluate(()=>{(window as typeof window & {hoverFocus:Element|null}).hoverFocus=document.activeElement;});
    await first.hover(); await popup.waitFor();
    expect(await page.evaluate(()=>document.activeElement === (window as typeof window & {hoverFocus:Element|null}).hoverFocus)).toBe(true);
    const preserved = await page.evaluate(()=> {
      const event=new KeyboardEvent("keydown",{key:"Escape",keyCode:229,bubbles:true,cancelable:true});
      document.dispatchEvent(event); return !event.defaultPrevented;
    });
    expect(preserved).toBe(true); expect(await popup.isVisible()).toBe(true);
    await page.evaluate(()=> {
      const menu=document.createElement("div");menu.setAttribute("role","menu"); menu.textContent="上层菜单";menu.style.cssText="position:fixed;z-index:9999;top:10px;left:10px;background:white";document.body.append(menu);
      const key=(event:KeyboardEvent)=>{if(event.key==="Escape"){(window as typeof window & {menuEscape:boolean}).menuEscape=!event.defaultPrevented;menu.remove();document.removeEventListener("keydown",key);}};
      document.addEventListener("keydown",key);
    });
    await page.keyboard.press("Escape"); expect(await page.getByRole("menu").count()).toBe(0); expect(await popup.isVisible()).toBe(true);
    expect(await page.evaluate(()=>(window as typeof window & {menuEscape:boolean}).menuEscape)).toBe(true);
    await page.keyboard.press("Escape"); expect(await popup.count()).toBe(0);
    // Passive native dialog return to a focused trigger must not reopen provenance.
    await first.focus(); await page.mouse.move(1,1); await first.hover(); await popup.waitFor();
    await page.evaluate(()=> {
      const dialog=document.createElement("dialog"), button=document.createElement("button");button.textContent="关闭测试对话框";button.onclick=()=>dialog.close();dialog.append(button);document.body.append(dialog);dialog.showModal();
    });
    await expect.poll(()=>popup.count()).toBe(0);
    await page.keyboard.press("Enter");
    expect(await first.evaluate(node=>node === document.activeElement)).toBe(true);
    expect(await popup.count()).toBe(0);
    await page.keyboard.press("Enter"); expect(await popup.isVisible()).toBe(true);
    results.push({fix,composition229:true,upperMenuFirst:true,modalClosedCitation:true,passiveReturnSuppressed:true}); return;
  }
  await first.click(); await popup.waitFor();
  if (fix === "hide-throws") { await page.keyboard.press("Escape"); await first.click(); await popup.waitFor(); }
  expect(await popup.getAttribute("popover")).toBeNull(); expect(await popup.isVisible()).toBe(true);
  expect(await triggers.count()).toBe(3);
  expect(await popup.getByRole("button",{name:"打开原文"}).evaluate(node=>node === document.activeElement)).toBe(true);
  await page.keyboard.press("Escape");
  expect(await popup.count()).toBe(0); expect(await first.evaluate(node=>node === document.activeElement)).toBe(true);
  await first.click(); await popup.waitFor();
  await page.keyboard.press("Enter");
  await expect.poll(()=>locations.length).toBe(1);
  expect(locations[0]).toContain("page-123");
  expect(await triggers.count()).toBe(3); expect(await body.getByRole("heading",{name:"正文首标题",exact:true}).count()).toBe(1);
  results.push({fix,fallbackVisible:true,triggersPreserved:3,originalAction:true,escapeFocus:true});
}

async function checkFix2(page: Page, fix: string, results: unknown[], modules: {framework:string;panel:string}, fixture: {
  run: typeof skillRunCompletedFixture; artifact: typeof skillRunArtifactFixture; source: typeof researchArtifactsFixture.evidence[number];
  anchor: {fileId:string;parseVersion:string;locationId:string;location:{kind:string;page:number}};
}) {
  if (fix.startsWith("cross-")) {
    // Mount two real exports from this exact sealed production build. No second
    // compilation, private React internals, copied DOM, or unsealed JS fixtures.
    // A browser expression keeps import() native; Vitest rewrites dynamic imports
    // inside Node test functions to an SSR helper that does not exist in Chromium.
    await page.evaluate(`(async()=>{window.__fix2Modules={framework:await import(${JSON.stringify(modules.framework)}),panel:await import(${JSON.stringify(modules.panel)})};})()`);
    await page.evaluate(({fixture})=>{
      const {framework,panel}=(window as typeof window & {__fix2Modules:{framework:Record<string,any>;panel:Record<string,any>}}).__fix2Modules;
      const react=Object.values(framework).find((value:any)=>value?.createElement) as any;
      const client=Object.values(framework).find((value:any)=>value?.createRoot) as any;
      if(!react||!client||!panel.WorkbenchSkillRunPanel)throw new Error("Missing production exports");
      document.getElementById("root")!.hidden=true;
      const host=document.createElement("div");host.className="wb-research-artifacts";host.style.cssText="width:1000px;max-width:95vw;margin:20px;display:grid;grid-template-columns:1fr 1fr;gap:40px";document.body.append(host);
      const run={...fixture.run,workflowVersion:"research-v2",state:"completed",artifacts:[{id:fixture.artifact.id,revision:2,kind:fixture.artifact.kind,state:"ready"}]};
      const make=(name:string)=>{
        const artifact={...fixture.artifact,revision:2,state:"ready",evidenceIds:[fixture.source.id],markdown:`# ${name}\n依据[材料:${fixture.source.id} p.123]，重复[材料:${fixture.source.id} p.123]。`};
        const api={getSkillRun:async()=>run,getSkillArtifact:async()=>artifact,getVerification:async()=>null};
        const feed={items:[{...run,runId:run.id,summary:name,anchors:{[artifact.id]:[fixture.anchor]}}],options:{signal:new AbortController().signal},record(){},reload(){},focus(){},select(){},writable:false};
        return react.createElement("section",{"data-twin":name},react.createElement(panel.WorkbenchSkillRunPanel,{projectId:"p1",authzEpoch:1,runIds:[run.id],api,feed,evidence:[fixture.source],onOriginal(){}}));
      };
      const root=client.createRoot(host);root.render(react.createElement(react.Fragment,null,react.createElement("button",{id:"twin-start",style:{gridColumn:"1 / -1"}},"双正文起点"),make("第一篇"),make("第二篇")));
      (window as typeof window & {unmountTwins:()=>void}).unmountTwins=()=>{root.unmount();host.remove();};
    },{modules,fixture});
    const a=page.locator('[data-twin="第一篇"] button.wb-citation'),b=page.locator('[data-twin="第二篇"] button.wb-citation');
    await a.first().waitFor();await b.first().waitFor();await page.getByRole("button",{name:"双正文起点"}).focus();
    for(let i=0;i<30;i++){await page.keyboard.press("Tab");if(await a.first().evaluate(node=>node===document.activeElement))break;}
    expect(await a.first().evaluate(node=>node===document.activeElement)).toBe(true);await page.keyboard.press("Enter");
    await page.evaluate(()=>{(window as typeof window & {twinAction:Element|null}).twinAction=document.activeElement;});
    const popup=page.locator(".wb-citation-popover");expect(await popup.getByRole("button",{name:"打开原文"}).evaluate(node=>node===document.activeElement)).toBe(true);
    expect(await popup.getAttribute("popover")).toBe(fix==="cross-native"?"manual":null);
    for(const target of [a.nth(1),b.first()]){
      await target.hover();expect(await a.first().getAttribute("aria-expanded")).toBe("true");expect(await target.getAttribute("aria-expanded")).toBe("false");
      expect(await page.evaluate(()=>document.activeElement===(window as typeof window & {twinAction:Element|null}).twinAction)).toBe(true);expect(await popup.count()).toBe(1);
    }
    await b.first().click();expect(await b.first().getAttribute("aria-expanded")).toBe("true");expect(await a.first().getAttribute("aria-expanded")).toBe("false");
    expect(await popup.getByRole("button",{name:"打开原文"}).evaluate(node=>node===document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");expect(await b.first().evaluate(node=>node===document.activeElement)).toBe(true);
    await page.evaluate(()=>(window as typeof window & {unmountTwins:()=>void}).unmountTwins());
    results.push({fix,twoProductionInstances:true,modules,sameHoverPreserved:true,crossHoverPreserved:true,clickSwitched:true,focusReturned:true});return;
  }
  const body=page.locator(".wb-skill-artifact:visible .wb-research-markdown"), first=body.locator("button.wb-citation").first(), popup=page.locator(".wb-citation-popover");
  if(fix.startsWith("native-order-")){
    await first.click();await popup.waitFor();
    await page.evaluate(order=>{
      const upper=document.createElement("div");upper.id="upper-native";upper.setAttribute("popover","manual");upper.textContent="后打开的原生层";
      document.body[order==="prepend"?"prepend":"append"](upper);upper.showPopover();
      const key=(event:KeyboardEvent)=>{if(event.key==="Escape"&&!event.defaultPrevented){upper.hidePopover();document.removeEventListener("keydown",key);}};
      document.addEventListener("keydown",key);
    },fix.endsWith("prepend")?"prepend":"append");
    expect(await page.locator("#upper-native").evaluate(node=>node.matches(":popover-open"))).toBe(true);
    await page.keyboard.press("Escape");expect(await page.locator("#upper-native").evaluate(node=>node.matches(":popover-open"))).toBe(false);
    expect(await popup.isVisible()).toBe(true);expect(await first.getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Escape");expect(await popup.count()).toBe(0);expect(await first.evaluate(node=>node===document.activeElement)).toBe(true);
    results.push({fix,firstEscapeUpper:true,secondEscapeCitation:true,focusReturned:true});return;
  }
  if(fix==="focus-exit"){
    await first.focus();await page.keyboard.press("Space");expect(await popup.getByRole("button",{name:"打开原文"}).evaluate(node=>node===document.activeElement)).toBe(true);
    await page.keyboard.press("Tab");expect(await popup.getByRole("button",{name:"关闭来源"}).evaluate(node=>node===document.activeElement)).toBe(true);
    await page.keyboard.press("Tab");await expect.poll(()=>popup.count()).toBe(0);expect(await first.getAttribute("aria-expanded")).toBe("false");
    expect(await page.evaluate(()=>document.activeElement===document.body)).toBe(true);
    await page.bringToFront();await first.click();await popup.waitFor();await popup.locator("strong").click();expect(await popup.isVisible()).toBe(true);
    await popup.getByRole("button",{name:"打开原文"}).click();await page.getByLabel("原件第 123 页",{exact:true}).waitFor();
    results.push({fix,forwardTabClosed:true,expandedReset:true,blankClickPreserved:true,originalClickPreserved:true});return;
  }
  expect(await body.getByRole("table").count()).toBe(0);const text=await body.textContent();
  expect(text).toContain("32.5 ms");expect(text).toContain("batch=16 | 2.7× | 345678901");expect(text).toContain("[1, p.123]");expect(text).toContain("[来源待核]");expect(text).not.toContain("[材料:");
  await first.click();expect(await popup.getByRole("button",{name:"打开原文"}).isVisible()).toBe(true);
  results.push({fix,allNumbersAndPipes:true,authorizedSuperscript:true,unknownInert:true,rawMarkerAbsent:true});
}

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("Skill panel / Chromium layout and citations", () => {
  let close: () => Promise<void>, browser: Browser, origin: string, csp: string;
  let productionModules: {framework:string;panel:string};
  const results: unknown[] = [];
  const evidenceDir = process.env.ITEM130_EVIDENCE_DIR ?? path.join(os.tmpdir(), "item130-panel-browser");
  const stamp = "2026-12-10T00:00:00Z";
  const session = { sessionId: "s1", studyId: "p1", title: "会话 p1", memoryMode: "confirm_first", createdAt: stamp };
  const source = { ...researchArtifactsFixture.evidence[0], id: "12345678-1234-1234-1234-123456789abc", projectId: "p1", sourceKey: "local_file:paper", pinnedRevision: "v1", kind:"local_file", displayName:"Sarathi-Serve.pdf · " + "超长授权文件名".repeat(40) };
  const textSource = {...source,id:"notes",sourceKey:"local_file:notes",displayName:"实验记录.txt"};
  const anchor = { fileId: "paper", parseVersion: "v1", locationId: "page-123", location: { kind: "pdf", page: 123 } };
  const markdown = ["# 正文首标题", "## 核心发现", `结果[材料:${source.id} p.123][材料：${source.id} p.123]，重复[材料:${source.id} p.123]。无页[材料:notes]。未知[材料:unknown p.123] [sid]。`,
    "|" + Array.from({length:12}, (_, n) => "条件" + n).join("|") + "|", "|" + "---|".repeat(12),
    "|" + "固定模型与负载，比较 SLO|".repeat(12), "",
    "| 方法 | 条件 | 指标 |", "| --- | --- | --- |", "| A\\|B | `a | b` | 32.5 ms / batch=16 |",
    "## 适用范围", ...Array<string>(25).fill("完整条件与原页依据留在正文，当前测试不发送任何模型请求。")].join("\n");
  const output = { ...skillRunArtifactFixture, revision: 2, evidenceIds: [source.id,textSource.id], markdown };
  beforeAll(async () => {
    ({ browser, base: origin, csp, close } = await openReader());
    const assets=await readdir(path.join(process.env.WORKBENCH_OUT!,"assets"));
    const panelModules=assets.filter(name=>/^WorkbenchSkillRunPanel-.*\.js$/.test(name)),frameworkModules=assets.filter(name=>/^framework-.*\.js$/.test(name));
    expect(panelModules).toHaveLength(1);expect(frameworkModules).toHaveLength(1);
    productionModules={framework:"/assets/"+frameworkModules[0],panel:"/assets/"+panelModules[0]};
    await mkdir(evidenceDir, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) {
      await writeFile(path.join(evidenceDir, "panel-browser-results.json"), JSON.stringify({ browser: browser.version(), csp, results }, null, 2));
    }
    await close?.();
  });
  const cases = [1011,1280,1440,390].flatMap(width => ["failed","running","completed","partial","billing"].map(state => ({ width, height: width === 1280 ? 800 : 900, state, long: false, confirmation: false, fix: "" })));
  for (const width of [320,420]) cases.push({width,height:740,state:"completed",long:false,confirmation:false,fix:""});
  cases.push({width:320,height:780,state:"failed",long:false,confirmation:false,fix:""});
  cases.push(...[1011,1440].map(width => ({ width, height: 900, state: "failed", long: true, confirmation: false, fix: "" })));
  cases.push(...[1011,1440].map(width => ({ width, height: 900, state: "running", long: false, confirmation: true, fix: "" })));
  cases.push(...["keyboard", "missing", "show-throws", "hide-throws", "layers", "scroll"].map(fix => ({width:1280,height:800,state:"completed",long:false,confirmation:false,fix})));
  cases.push(...["cross-native","cross-fallback","native-order-prepend","native-order-append","focus-exit","table-fallback"].map(fix=>({width:1280,height:800,state:"completed",long:false,confirmation:false,fix})));
  it.each(cases)("keeps $state body compact at $width px under strict CSP (257 citations: $long, confirmation: $confirmation, fix: $fix)", async ({width,height,state,long,confirmation,fix}) => {
    const context = await browser.newContext({ bypassCSP: false, hasTouch: width === 390, viewport: {width,height} });
    const page = await context.newPage(), errors: string[] = [], unexpected: string[] = [], locations: string[] = [];
    page.setDefaultTimeout(5_000);
    const caseName = `${width}-${state}${long ? "-257" : confirmation ? "-confirmation" : ""}${fix ? "-" + fix : ""}`;
    let revoked = false;
    const pages = [1,3,12], pdf = originalPagePdf();
    const currentOutput = { ...output, state: state === "completed" ? "ready" : "partial",
      markdown: long ? "# 正文首标题\n" + Array.from({length:257}, (_, i) => `依据[材料:${source.id} p.${pages[i % pages.length]}]。`).join("") + "\n" + markdown.split("\n").slice(3).join("\n") : output.markdown };
    if (fix === "keyboard") currentOutput.markdown = currentOutput.markdown.replace(`重复[材料:${source.id} p.123]`, `重复[材料:${source.id} p.3]`);
    if(fix === "table-fallback")currentOutput.markdown=`# 正文首标题\n| 条件 | 指标 |\n| --- | --- |\n| A[材料:${source.id} p.123] [材料:unknown p.4] | 32.5 ms |\n| batch=16 | 2.7× | 345678901 |`;
    const currentAnchors = long ? pages.map(page => ({...anchor,locationId:"page-"+page,location:{kind:"pdf",page}})) : [anchor];
    if (fix === "keyboard") currentAnchors.push({...anchor,locationId:"page-3",location:{kind:"pdf",page:3}});
    let previews = 0, starts = 0;
    const snapshot = { ...skillRunCompletedFixture, workflowVersion: "research-v2", state: state === "billing" ? "failed" : state,
      artifacts: [{...skillRunCompletedFixture.artifacts[0],revision:2,state:currentOutput.state}, { ...skillRunCompletedFixture.artifacts[0],id:"older-note",revision:1 }], errorCode: state === "failed" ? "output_length" : state === "billing" ? "stage_timeout" : null };
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", msg => { if (/Content Security Policy|EvalError|compiling schema/i.test(msg.text())) errors.push(msg.text()); });
    await context.addInitScript(() => {
      const w = window as typeof window & { violations: string[] };
      w.violations = []; document.addEventListener("securitypolicyviolation", e => w.violations.push(e.effectiveDirective));
    });
    if (["missing", "show-throws", "hide-throws"].includes(fix)) await context.addInitScript(mode => {
      if (mode === "missing") for (const key of ["showPopover","hidePopover"]) Object.defineProperty(HTMLElement.prototype,key,{configurable:true,value:undefined});
      else Object.defineProperty(HTMLElement.prototype,mode === "show-throws" ? "showPopover" : "hidePopover",{
        configurable:true,value:() => { throw new DOMException("Synthetic native API failure", "InvalidStateError"); },
      });
    },fix);
    if(fix === "cross-fallback")await context.addInitScript(()=>{
      Object.defineProperty(HTMLElement.prototype,"showPopover",{configurable:true,get:()=>{throw new DOMException("Synthetic getter failure","InvalidStateError");}});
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
      if (p.endsWith("/private-research/cards")) return json({ cards: [] });
      if (p.endsWith("/research-cards")) return json({sessionId:"s1",cards:[]});
      if (p.endsWith("/research-turns")) return json({items:[{...snapshot, runId:snapshot.id, artifactRefs:snapshot.artifacts, createdAt:1, summary:"离线长稿验收", nextAction: state === "failed" ? "retry" : "read",
        verification: state === "billing" ? {nextAction:"reconcile",finish:"timeout"} : undefined,
        anchors: revoked ? {} : {[output.id]:currentAnchors} }, ...([320,420,1280].includes(width) && state === "completed" ? [{...snapshot,id:"run-other",runId:"run-other",artifacts:[],artifactRefs:[],createdAt:0,summary:"另一项合成成果",nextAction:"read"} ] : [])].sort((a,b) => a.createdAt - b.createdAt), cursor:null,writable:true});
      if (p === "/api/agent/local-files") return json({files:[],total:0,offset:0,limit:100});
      if (p.endsWith("/limits")) return json({limits:{singleFileBytes:{pdf:1000000,txt:1000000,md:1000000,html:1000000},accountBytes:10000000,accountFiles:100},usage:{bytes:0,files:0},remaining:{bytes:10000000,files:100}});
      if (p === "/api/agent/usage") return json({ track1:{charged:0,dailyGenerationLimit:10,active:0,activeJobLimit:2,resetsAt:"2099-01-01T00:00:00Z"},track2:{configured:false,state:"unconfigured",limits:{turns:100,tokens:10000,costNusd:1000000,activeExecutions:2,activeStreams:2},used:{turns:0,tokens:0,costNusd:0,activeExecutions:0,activeStreams:0},resetsAt:"2099-01-01T00:00:00Z"} });
      if (p.endsWith("/evidence")) return json({items:revoked ? [] : [source,textSource],nextCursor:null});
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
      if (p.endsWith("/charges") && (width === 420 || width === 320)) return json({
        runId:snapshot.id, revision:snapshot.revision, budget:null, attempts:[{stage:"ingest_evidence",attempt:1,status:"settled",amountNusd:"79250000"}],
      });
      if (p.includes("/artifacts/")) return json(p.endsWith("/older-note") ? {...output,id:"older-note",revision:1,markdown:"# 旧版报告"} : currentOutput);
      if (p.endsWith("/events")) return route.fulfill({contentType:"text/event-stream",body:""});
      if (p.endsWith("/skill-runs/run-other")) return json({...snapshot,id:"run-other",artifacts:[]});
      if (p.includes("/skill-runs/")) return json(snapshot);
      if (p.includes("/local-files/paper/reader")) return json({file:{fileId:"paper",filename:"Sarathi-Serve.pdf",format:"pdf",byteLength:1000,parseVersion:"v1",totalPages:123}});
      if (p.includes("/local-files/paper/locations/")) {
        locations.push(p);
        if (!long && !["keyboard","missing","show-throws","hide-throws","focus-exit"].includes(fix)) return route.fulfill({status:410,json:{detail:{code:"location_unavailable"}}});
        const target = currentAnchors.find(a => p.endsWith("/" + a.locationId))!;
        return json({ segment: {...target,representation:"native",text:"Synthetic original page"} });
      }
      if (p.includes("/local-files/paper/pages/")) return route.fulfill({contentType:"application/pdf",body:pdf});
      unexpected.push(p); return route.fulfill({status:500,json:{detail:{code:"unmocked"}}});
    });
    try {
      const renderStarted = Date.now();
      await page.goto(origin + "/research?project=p1&session=s1");
      await page.getByRole("button", {name:"查看成果",exact:true}).last().click();
      const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown");
      await body.getByRole("heading", {name:"正文首标题",exact:true}).waitFor();
      await body.locator("button.wb-citation").first().waitFor();
      if (fix) {
        if(["cross-native","cross-fallback","native-order-prepend","native-order-append","focus-exit","table-fallback"].includes(fix)){
          await checkFix2(page,fix,results,productionModules,{run:skillRunCompletedFixture,artifact:skillRunArtifactFixture,source:{...source,kind:"local_file"},anchor});
        } else await checkFix1(page, fix, locations, results);
        expect(errors).toEqual([]); expect(unexpected).toEqual([]);
        expect(await page.evaluate(() => (window as typeof window & {violations:string[]}).violations)).toEqual([]);
        await page.screenshot({path:path.join(evidenceDir,`fix1-${fix}.png`)});
        return;
      }
      const metrics = await body.evaluate(el => {
        const heading = el.querySelector("h4,h5")!, panel = el.closest(".wb-research-tabpanel")!;
        const table = el.querySelector(".wb-paper-table")!;
        return {top:heading.getBoundingClientRect().top, overflow:document.documentElement.scrollWidth-innerWidth,
          paneOverflow:panel.scrollWidth-panel.clientWidth,bodyOverflow:el.scrollWidth-el.clientWidth,tableOverflow:table.scrollWidth-table.clientWidth};
      });
      const renderMs = Date.now() - renderStarted;
      if (long) expect(renderMs).toBeLessThan(5_000);
      results.push({width,height,state,long,confirmation,metrics,renderMs});
      const picker = page.getByRole("combobox", {name:"切换成果"});
      expect(await picker.count()).toBe([320,420,1280].includes(width) && state === "completed" ? 1 : 0);
      if (await picker.count()) expect(await picker.inputValue()).toBe(snapshot.id);
      // Reading starts without scrolling and wide tables scroll within their own frame.
      const citation = body.locator("button.wb-citation").first();
      expect(await citation.textContent()).toBe(long ? "[1, p.1]" : "[1, p.123]");
      expect(await citation.getAttribute("aria-label")).toContain("Sarathi-Serve.pdf");
      expect(await citation.locator("..").evaluate(node => node.tagName)).toBe("SUP");
      expect(await body.getByRole("table").nth(1).getByRole("cell").allTextContents()).toEqual(["A|B", "a | b", "32.5 ms / batch=16"]);
      expect(await citation.evaluate(button => {
        const { left, top, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      })).toBe(true);
      expect(metrics.overflow).toBe(0); expect(metrics.paneOverflow).toBe(0); expect(metrics.bodyOverflow).toBe(0);
      expect(metrics.tableOverflow).toBeGreaterThan(0);
      expect(metrics.top).toBeLessThan(height / 2);
      const controls = page.locator(".wb-artifacts-header .wb-run-heading:visible");
      expect(await controls.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
      if (state === "completed") {
        const rows = await page.locator('[data-header-row]:visible').evaluateAll(elements => elements.map(el => {
          const box = el.getBoundingClientRect(); return { row: el.getAttribute("data-header-row"), top: box.top, height: box.height };
        }));
        expect(rows.map(row => row.row)).toEqual(["primary", "reading"]);
        expect(rows[0].height).toBeLessThanOrEqual(49);
        expect(rows[1].height).toBeLessThan(55);
        if (await picker.count()) {
          expect(await picker.getByRole("option").last().textContent()).toContain("精读论文 · 离线长稿验收");
          expect(await picker.evaluate(node => node.getBoundingClientRect().height)).toBe(32);
        }
        if (width === 420 || width === 320) {
          expect(await page.locator(".wb-agent-reader > .wb-agent-mobile-tabs:visible").count()).toBe(0);
          expect(rows[1].top + rows[1].height - rows[0].top).toBeLessThan(106);
          const actions = page.locator(".wb-reading-tool:visible, .wb-details-toggle:visible, .wb-run-switch select:visible");
          expect(await actions.evaluateAll(elements => elements.every(el => {
            const box = el.getBoundingClientRect();
            return box.width >= 32 && box.height >= 32 && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          }))).toBe(true);
          const charge = page.getByRole("button",{name:/查看费用明细/});
          expect(await charge.evaluate(el => !!el.closest("footer"))).toBe(true);
          await charge.click();
          expect(await page.locator(".wb-run-charges:visible").evaluate(el => {
            const box = el.getBoundingClientRect(), owner = el.closest(".wb-run-details")!.getBoundingClientRect();
            return document.activeElement === el && box.top >= owner.top && box.bottom <= owner.bottom + 1;
          })).toBe(true);
          await page.keyboard.press("Escape");
        }
        results.push({width,height,state,rows});
      }
      expect(await body.locator("button.wb-citation").count()).toBe(long ? 257 : 3);
      const footer = page.locator(".wb-result-actions:visible");
      const initialBottom = await footer.evaluate(el => el.getBoundingClientRect().bottom);
      expect(initialBottom).toBeLessThanOrEqual(height);
      await page.locator(".wb-research-tabpanel:has(.wb-skill-runs)").evaluate(el => { el.scrollTop = 220; });
      expect(await footer.evaluate(el => el.getBoundingClientRect().bottom)).toBeCloseTo(initialBottom, 0);
      await page.locator(".wb-research-tabpanel:has(.wb-skill-runs)").evaluate(el => { el.scrollTop = 0; });
      if (state !== "completed") {
        expect(await page.getByRole("button",{name:"PPTX（需完整成稿）"}).isDisabled()).toBe(true);
        expect(await footer.getByText(/可导出 PPTX/).count()).toBe(1);
      }
      if (state === "billing") {
        const warning = page.getByText("费用待核销，已禁止自动重跑", {exact:true});
        expect(await warning.count()).toBe(1);
        expect(await warning.locator("..").textContent()).toContain("实际费用暂未知");
        expect(await page.getByText("执行已停止（超时）",{exact:true}).count()).toBeGreaterThan(0);
      }
      const markdownLabel = state === "failed" || state === "billing" ? "阶段记录 .md" : "Markdown";
      expect(await page.getByRole("link", {name:markdownLabel,exact:true}).getAttribute("href")).toContain("format=md");
      if (state === "completed") expect(await page.getByRole("link", {name:"PPTX",exact:true}).getAttribute("href")).toContain("format=pptx");
      await page.screenshot({path:path.join(evidenceDir,`panel-${caseName}.png`)});
      if (state === "completed") {
        const workspace = page.locator(".wb-agent-workspace"), detailsToggle = page.getByRole("button", {name:"溯源与详情",exact:true});
        const popup = page.getByRole("dialog", {name:"来源 [1]",exact:true});
        await citation.hover(); await popup.waitFor();
        expect(await popup.textContent()).toContain("Sarathi-Serve.pdf");
        await citation.click();
        await citation.click();
        expect(await popup.count()).toBe(0);
        await detailsToggle.click();
        expect(await detailsToggle.getAttribute("aria-expanded")).toBe("true");
        await citation.focus(); await page.keyboard.press("Enter"); await popup.waitFor();
        expect(await detailsToggle.getAttribute("aria-expanded")).toBe("false");
        expect(await popup.getByRole("button", {name:"打开原文"}).evaluate(node=>node === document.activeElement)).toBe(true);
        const bounds = await popup.evaluate(node => {
          const box = node.getBoundingClientRect(), panel = document.querySelector(".wb-research-tabpanel:has(.wb-skill-runs)")!;
          const body = document.querySelector(".wb-skill-artifact:not([hidden]) .wb-research-markdown")!;
          return {left:box.left,right:box.right,top:box.top,bottom:box.bottom,viewportWidth:innerWidth,viewportHeight:innerHeight,
            overflow:document.documentElement.scrollWidth-innerWidth,panelOverflow:panel.scrollWidth-panel.clientWidth,bodyOverflow:body.scrollWidth-body.clientWidth};
        });
        expect(bounds.left).toBeGreaterThanOrEqual(0); expect(bounds.right).toBeLessThanOrEqual(width);
        expect(bounds.top).toBeGreaterThanOrEqual(0); expect(bounds.bottom).toBeLessThanOrEqual(height);
        expect([bounds.overflow,bounds.panelOverflow,bounds.bodyOverflow]).toEqual([0,0,0]);
        await page.screenshot({path:path.join(evidenceDir,`citation-${caseName}.png`)});
        await page.keyboard.press("Escape");
        expect(await popup.count()).toBe(0);
        expect(await citation.evaluate(node => node === document.activeElement)).toBe(true);
        expect(await workspace.getAttribute("data-reader-open")).toBe("true");
        expect(await detailsToggle.getAttribute("aria-expanded")).toBe("false");
        await citation.click(); await popup.waitFor();
        await body.locator("button.wb-citation").nth(1).click();
        expect(await popup.count()).toBe(1);
        await page.locator(".wb-quote-menu > summary:visible").click();
        expect(await popup.count()).toBe(0);
        await citation.focus(); await page.keyboard.press("Space"); await popup.waitFor();
        expect(await page.locator(".wb-reading-tools details[open]:visible").count()).toBe(0);
        await body.getByRole("heading", {name:"正文首标题",exact:true}).click();
        expect(await popup.count()).toBe(0);
        if (width === 390) await citation.tap();
        else await citation.click();
        await popup.waitFor();
        await page.keyboard.press("Escape");
        results.push({name:"citation popup layers",width,hover:true,click:true,keyboard:["Enter","Space"],touch:width === 390,focusReturned:true,readerOpen:true,exclusive:true,bounds});
        const pageLess = body.getByRole("button",{name:"实验记录.txt · 无固定页码，查看来源"});
        expect(await pageLess.textContent()).toBe("[2]");
        await pageLess.click();
        const pageLessPopup = page.getByRole("dialog",{name:"来源 [2]",exact:true});
        expect(await pageLessPopup.textContent()).toContain("无固定页码 · 定位暂不可用");
        expect(await pageLessPopup.getByRole("button",{name:"打开原文"}).count()).toBe(0);
        await page.keyboard.press("Escape");
      }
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
          expect(await page.getByRole("dialog", {name:"来源 [1]",exact:true}).getByRole("button", {name:"打开原文"}).evaluate(node=>node === document.activeElement)).toBe(true);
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
          await page.getByRole("dialog", {name:"来源 [1]",exact:true}).getByRole("button", {name:"打开原文"}).click();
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

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("structured diagnostics / sealed Chromium workbench", () => {
  let browser: Browser, origin: string, csp: string, close: () => Promise<void>;
  const results: unknown[] = [];
  const evidenceDir = path.join(process.env.ITEM130_EVIDENCE_DIR ?? path.join(os.tmpdir(), "item130-panel-browser"), "diagnostics");
  beforeAll(async () => {
    ({ browser, base: origin, csp, close } = await openReader());
    await mkdir(evidenceDir, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) await writeFile(path.join(evidenceDir, "diagnostics-results.json"), JSON.stringify({ browser: browser.version(), csp, results }, null, 2));
    await close?.();
  });
  const cases = [1440, 390].flatMap(width => ["light", "dark"].flatMap(theme =>
    ["exceeded", "unknown", "within_budget", "single_source_scope"].map(status => ({ width, theme, status }))));
  it.each(cases)("keeps $status outside Markdown at $width px in $theme", async ({ width, theme, status }) => {
    const context = await browser.newContext({ bypassCSP: false, viewport: { width, height: 900 }, hasTouch: width === 390 });
    const page = await context.newPage(), errors: string[] = [], unexpected: string[] = [];
    page.setDefaultTimeout(6000);
    await context.addInitScript(theme => {
      localStorage.setItem("sage-research-theme", theme);
      const state = window as typeof window & { diagnosticsCsp: string[] };
      state.diagnosticsCsp = [];
      document.addEventListener("securitypolicyviolation", event => state.diagnosticsCsp.push(event.effectiveDirective));
    }, theme);
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    const stamp = "2026-12-28T00:00:00Z";
    const session = { sessionId: "s1", studyId: "p1", title: "诊断验收", memoryMode: "confirm_first", createdAt: stamp };
    const project = { id: "p1", name: "诊断验收", description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 };
    const source = { ...researchArtifactsFixture.evidence[0], kind: "local_file", sourceKey: "local_file:diagnostics-paper", pinnedRevision: "v1", displayName: "核验材料.pdf" };
    const markdown = ["# 诊断正文", `作者的可执行结论保持原样[材料:${source.id} p.7]。`, "## 实验条件",
      "|" + Array.from({ length: 12 }, (_, i) => "条件" + i).join("|") + "|", "|" + "---|".repeat(12),
      "|" + "固定负载与硬件|".repeat(12)].join("\n");
    const artifact = { ...skillRunArtifactFixture, revision: 2, state: "ready", evidenceIds: [source.id], markdown };
    const run = { ...skillRunCompletedFixture, workflowVersion: "research-v2", artifacts: [{ ...skillRunCompletedFixture.artifacts[0], revision: 2, state: "ready" }] };
    const check = { attempt: 1, stage: "causal_chain_reading", finish: "stop", charsInBody: markdown.length, charsStored: markdown.length,
      elapsedMs: 1, groups: 1, atoms: 1, located: 1, supported: 0, flagged: 0, nextAction: "review",
      codes: status === "within_budget" ? [] : [{ code: status === "single_source_scope" ? status : "budget_" + (status === "exceeded" ? "exceeded" : "unknown"), count: 1 }],
      issues: status === "within_budget" ? [] : [{ code: "interval_insufficient", blockId: "b1", ordinal: 1, validSpanIds: [], recheckLocations: [
        { sourceIndex: 1, page: 7, label: "Table 3", complete: true, sourceKey: "local_file:never-render-this" },
        { sourceIndex: 1, page: null, complete: false }, { sourceIndex: 0, label: "/tmp/never-render-this", complete: false }] }],
      experimentBudget: status === "single_source_scope" ? undefined : { status, executable: status === "within_budget",
        gpuHours: status === "unknown" ? null : status === "exceeded" ? "16" : "3.0", maxGpuHours: status === "unknown" ? null : "8", reduceRows: status === "exceeded" ? [1] : [] } };
    if (status === "single_source_scope") check.issues = [];
    let blocked = false, revoked = false;
    await page.route("**/api/**", async route => {
      const pathname = new URL(route.request().url()).pathname, json = (value: unknown) => route.fulfill({ json: value });
      if (pathname === "/api/session") return json({ authenticated: true, csrf_token: "offline", expires_at: "2099-01-01T00:00:00Z", member: {
        user_id: "owner-A", username: "owner-A", display_name: "Owner", auth_provider: "local", github_id: null, github_login: null,
        is_admin: false, status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2 } });
      if (pathname === "/api/agent/workspace") return json({ projects: [project], sessions: [session], nextCursor: null });
      if (pathname === "/api/research/studies") return json({ studies: [project], total: 1, offset: 0, limit: 20 });
      if (pathname.endsWith("/jobs")) return json({ jobs: [], total: 0, offset: 0, limit: 20 });
      if (pathname === "/api/agent/sessions") return json({ sessions: [session], total: 1, hasMore: false });
      if (pathname === "/api/agent/sessions/s1") return json({ ...session, messages: [], turns: [] });
      if (pathname.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
      if (pathname.endsWith("/materials")) return json({ studyId: "p1", references: [], pending: false });
      if (pathname.endsWith("/private-research/cards")) return json({ cards: [] });
      if (pathname.endsWith("/research-cards")) return json({ sessionId: "s1", cards: [] });
      const snapshot = { ...run, state: revoked ? "revoked" : blocked ? "failed" : run.state, sourceRedacted: revoked,
        errorCode: blocked ? "billing_unknown" : null };
      if (pathname.endsWith("/research-turns")) return json({ items: [{ ...snapshot, runId: run.id, artifactRefs: run.artifacts, createdAt: 1,
        summary: "诊断验收", nextAction: "read" }], cursor: null, writable: true });
      if (pathname === "/api/agent/local-files") return json({ files: [], total: 0, offset: 0, limit: 100 });
      if (pathname.endsWith("/limits")) return json({ limits: { singleFileBytes: { pdf: 1000000, txt: 1000000, md: 1000000, html: 1000000 }, accountBytes: 10000000, accountFiles: 100 }, usage: { bytes: 0, files: 0 }, remaining: { bytes: 10000000, files: 100 } });
      if (pathname === "/api/agent/usage") return json({ track1: { charged: 0, dailyGenerationLimit: 10, active: 0, activeJobLimit: 2, resetsAt: "2099-01-01T00:00:00Z" }, track2: { configured: false, state: "unconfigured", limits: { turns: 100, tokens: 10000, costNusd: 1000000, activeExecutions: 2, activeStreams: 2 }, used: { turns: 0, tokens: 0, costNusd: 0, activeExecutions: 0, activeStreams: 0 }, resetsAt: "2099-01-01T00:00:00Z" } });
      if (pathname.endsWith("/evidence")) return json({ items: revoked ? [] : [source], nextCursor: null });
      if (pathname.endsWith("/judgments")) return json({ items: [], nextCursor: null });
      if (pathname.endsWith("/mechanism-matrix")) return json({ projectId: "p1", items: [], nextCursor: null, evidenceSections: {} });
      if (pathname.includes("/verification")) return json(check);
      if (pathname.includes("/artifacts/")) return json(artifact);
      if (pathname.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "" });
      if (pathname.includes("/skill-runs/")) return json(snapshot);
      unexpected.push(pathname); return route.fulfill({ status: 500, json: {} });
    });
    try {
      await page.goto(origin + "/research?project=p1&session=s1");
      await page.getByRole("button", { name: "查看成果", exact: true }).last().click();
      const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown");
      await body.getByRole("heading", { name: "诊断正文", exact: true }).waitFor();
      expect(await page.locator("html").getAttribute("data-theme")).toBe(theme);
      const original = await body.textContent(), toggle = page.getByRole("button", { name: "溯源与详情", exact: true });
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      const notice = page.getByRole("button", { name: new RegExp((status === "exceeded" ? "超出实验预算" : status === "unknown" ? "实验预算信息不足" : status === "single_source_scope" ? "仅基于当前单篇材料" : "") + ".*查看核验提醒$"), exact: true });
      if (status === "within_budget") { expect(await notice.count()).toBe(0); await toggle.click(); }
      else {
        expect(await notice.getAttribute("data-tone")).toBe(status === "single_source_scope" ? "neutral" : "warning");
        expect(await notice.evaluate(node => !!node.closest(".wb-research-markdown"))).toBe(false);
        expect(await notice.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(36);
        await page.locator(".wb-result-actions:visible a").first().focus();
        await notice.click();
        expect(await page.locator(".wb-reading-tools details[open]").count()).toBe(0);
        expect(await page.getByRole("region", { name: "核验与历史版本" }).evaluate(node => node === document.activeElement)).toBe(true);
      }
      await page.locator(".wb-verification").evaluate(node => { (node as HTMLDetailsElement).open = true; });
      const details = page.locator(".wb-run-details:visible"), text = await details.locator(".wb-verification").textContent();
      expect(text).not.toMatch(/never-render-this|local_file:|\/tmp\//);
      if (status !== "within_budget" && status !== "single_source_scope") { expect(text).toContain("来源 1 · p.7 · Table 3"); expect(text).toContain("部分定位"); }
      if (status === "exceeded") { expect(text).toContain("预计 16 / 8 GPU·h"); expect(text).toContain("建议优先缩减第 1 行"); }
      if (status === "unknown") { expect(text).toContain("预算未知（待核算）"); expect(text).not.toContain("0 GPU"); }
      if (status === "within_budget") expect(text).toContain("预算内 · 预计 3.0 / 8 GPU·h");
      const overflow = await page.evaluate(() => ({ document: document.documentElement.scrollWidth - innerWidth,
        panels: [...document.querySelectorAll<HTMLElement>(".wb-agent-reader, .wb-run-details:not([hidden]), .wb-skill-artifact:not([hidden])")].map(node => node.scrollWidth - node.clientWidth) }));
      expect(overflow.document).toBe(0); expect(overflow.panels.every(value => value === 0)).toBe(true);
      await page.screenshot({ path: path.join(evidenceDir, `${width}-${theme}-${status}-details.png`) });
      await page.getByRole("region", { name: "核验与历史版本" }).focus();
      await page.keyboard.press("Escape");
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      expect(await toggle.evaluate(node => node === document.activeElement)).toBe(true);
      expect(await body.textContent()).toBe(original);
      const rows = await page.locator("[data-header-row]:visible").evaluateAll(nodes => nodes.map(node => ({ row: node.getAttribute("data-header-row"), height: node.getBoundingClientRect().height })));
      expect(rows.map(row => row.row)).toEqual(["primary", "reading"]);
      expect(rows[0].height).toBeLessThanOrEqual(49); expect(rows[1].height).toBeLessThan(55);
      expect(await body.locator("sup > button.wb-citation").first().textContent()).toBe("[1, p.7]");
      expect(await body.locator(".wb-paper-table").evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
      await page.screenshot({ path: path.join(evidenceDir, `${width}-${theme}-${status}-reading.png`) });
      blocked = true;
      await toggle.click(); await page.getByRole("button", { name: "重新读取运行状态" }).click();
      await page.getByText("费用待核销，已禁止自动重跑", { exact: true }).waitFor();
      expect(await notice.count()).toBe(0);
      revoked = true;
      await page.getByRole("button", { name: "重新读取运行状态" }).click();
      await page.getByText(/来源或访问已撤销|已撤销：原始来源/).waitFor();
      expect(await page.locator(".wb-verification").count()).toBe(0); expect(await notice.count()).toBe(0);
      const violations = await page.evaluate(() => (window as typeof window & { diagnosticsCsp: string[] }).diagnosticsCsp);
      expect(errors).toEqual([]); expect(unexpected).toEqual([]); expect(violations).toEqual([]);
      results.push({ width, theme, status, overflow, rows, noticeFocusedVerification: status !== "within_budget", escapeFocus: true,
        billingPriority: true, revocationCleared: true, bodyUnchanged: true, errors, violations });
    } catch (error) { await page.screenshot({ path: path.join(evidenceDir, `${width}-${theme}-${status}-failure.png`) }); throw error; }
    finally { await context.close(); }
  }, 30_000);
});

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("Fix1 versioned diagnostics / sealed Chromium workbench", () => {
  let browser: Browser, origin: string, csp: string, close: () => Promise<void>;
  const results: unknown[] = [];
  const evidenceDir = path.join(process.env.ITEM130_EVIDENCE_DIR ?? path.join(os.tmpdir(), "item130-panel-browser"), "fix1");
  beforeAll(async () => {
    ({ browser, base: origin, csp, close } = await openReader());
    await mkdir(evidenceDir, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) await writeFile(path.join(evidenceDir, "fix1-results.json"), JSON.stringify({ browser: browser.version(), csp, results }, null, 2));
    await close?.();
  });
  const cases = [1440, 390].flatMap(width => ["null-ready", "null-revision", "late", "retry", "missing-issues", "missing-codes", "dirty", "non-arrays", "ime"]
    .map(mode => ({ width, theme: width === 390 ? "dark" : "light", mode })));
  it.each(cases)("protects $mode at $width px", async ({ width, theme, mode }) => {
    const status: string = String("exceeded");
    const context = await browser.newContext({ bypassCSP: false, viewport: { width, height: 900 }, hasTouch: width === 390 });
    const page = await context.newPage(), errors: string[] = [], unexpected: string[] = [];
    page.setDefaultTimeout(6000);
    await context.addInitScript(theme => {
      localStorage.setItem("sage-research-theme", theme);
      const state = window as typeof window & { diagnosticsCsp: string[] };
      state.diagnosticsCsp = [];
      document.addEventListener("securitypolicyviolation", event => state.diagnosticsCsp.push(event.effectiveDirective));
    }, theme);
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    const stamp = "2026-12-28T00:00:00Z";
    const session = { sessionId: "s1", studyId: "p1", title: "诊断验收", memoryMode: "confirm_first", createdAt: stamp };
    const project = { id: "p1", name: "诊断验收", description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 };
    const source = { ...researchArtifactsFixture.evidence[0], kind: "local_file", sourceKey: "local_file:diagnostics-paper", pinnedRevision: "v1", displayName: "核验材料.pdf" };
    const markdown = ["# 诊断正文", `作者的可执行结论保持原样[材料:${source.id} p.7]。`, "## 实验条件",
      "|" + Array.from({ length: 12 }, (_, i) => "条件" + i).join("|") + "|", "|" + "---|".repeat(12),
      "|" + "固定负载与硬件|".repeat(12)].join("\n");
    const artifact = { ...skillRunArtifactFixture, revision: 2, state: "ready", evidenceIds: [source.id], markdown };
    const run = { ...skillRunCompletedFixture, workflowVersion: "research-v2", artifacts: [{ ...skillRunCompletedFixture.artifacts[0], revision: 2, state: "ready" }] };
    const check: any = { attempt: 1, stage: "causal_chain_reading", finish: "stop", charsInBody: markdown.length, charsStored: markdown.length,
      elapsedMs: 1, groups: 1, atoms: 1, located: 1, supported: 0, flagged: 0, nextAction: "review",
      codes: status === "within_budget" ? [] : [{ code: status === "single_source_scope" ? status : "budget_" + (status === "exceeded" ? "exceeded" : "unknown"), count: 1 }],
      issues: status === "within_budget" ? [] : [{ code: "interval_insufficient", blockId: "b1", ordinal: 1, validSpanIds: [], recheckLocations: [
        { sourceIndex: 1, page: 7, label: "Table 3", complete: true, sourceKey: "local_file:never-render-this" },
        { sourceIndex: 1, page: null, complete: false }, { sourceIndex: 0, label: "/tmp/never-render-this", complete: false }] }],
      experimentBudget: status === "single_source_scope" ? undefined : { status, executable: status === "within_budget",
        gpuHours: status === "unknown" ? null : status === "exceeded" ? "16" : "3.0", maxGpuHours: status === "unknown" ? null : "8", reduceRows: status === "exceeded" ? [1] : [] } };
    if (status === "single_source_scope") check.issues = [];
    let blocked = false, revoked = false, generation = 0, calls = 0, release: (() => void) | undefined;
    let retryFailed = false;
    const transition = mode.startsWith("null-") || mode === "late";
    artifact.state = transition ? "partial" : "ready";
    run.artifacts[0].state = artifact.state;
    check.issues[0].recheckLocations[0].label = "Tab. 3";
    if (mode === "missing-issues") { delete check.issues; delete check.experimentBudget; }
    if (mode === "missing-codes") { delete check.codes; delete check.experimentBudget; check.issues[0].code = "budget_exceeded"; }
    if (mode === "dirty") { check.codes = [null, 123, {}, {code:" BUDGET_EXCEEDED ",count:2}, {code:"budget_exceeded",count:3}]; check.issues.unshift(null, 123, {}); }
    if (mode === "non-arrays") { check.codes = {}; check.issues = 123; delete check.experimentBudget; }

    await page.route("**/api/**", async route => {
      const pathname = new URL(route.request().url()).pathname, json = (value: unknown) => route.fulfill({ json: value });
      if (pathname === "/api/session") return json({ authenticated: true, csrf_token: "offline", expires_at: "2099-01-01T00:00:00Z", member: {
        user_id: "owner-A", username: "owner-A", display_name: "Owner", auth_provider: "local", github_id: null, github_login: null,
        is_admin: false, status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2 } });
      if (pathname === "/api/agent/workspace") return json({ projects: [project], sessions: [session], nextCursor: null });
      if (pathname === "/api/research/studies") return json({ studies: [project], total: 1, offset: 0, limit: 20 });
      if (pathname.endsWith("/jobs")) return json({ jobs: [], total: 0, offset: 0, limit: 20 });
      if (pathname === "/api/agent/sessions") return json({ sessions: [session], total: 1, hasMore: false });
      if (pathname === "/api/agent/sessions/s1") return json({ ...session, messages: [], turns: [] });
      if (pathname.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
      if (pathname.endsWith("/materials")) return json({ studyId: "p1", references: [], pending: false });
      if (pathname.endsWith("/private-research/cards")) return json({ cards: [] });
      if (pathname.endsWith("/research-cards")) return json({ sessionId: "s1", cards: [] });
      const liveArtifact = generation ? {...artifact, revision:mode === "null-ready" ? 2 : 3, state:"ready", markdown:mode === "null-ready" ? markdown : markdown.replace("诊断正文", "更新正文")} : artifact;
      const snapshot = { ...run, revision:run.revision + generation,
        artifacts:[{...run.artifacts[0],revision:liveArtifact.revision,state:liveArtifact.state}], state: revoked ? "revoked" : blocked ? "failed" : run.state, sourceRedacted: revoked,
        errorCode: blocked ? "billing_unknown" : null };
      if (pathname.endsWith("/research-turns")) return json({ items: [{ ...snapshot, runId: run.id, artifactRefs: run.artifacts, createdAt: 1,
        summary: "诊断验收", nextAction: "read" }], cursor: null, writable: true });
      if (pathname === "/api/agent/local-files") return json({ files: [], total: 0, offset: 0, limit: 100 });
      if (pathname.endsWith("/limits")) return json({ limits: { singleFileBytes: { pdf: 1000000, txt: 1000000, md: 1000000, html: 1000000 }, accountBytes: 10000000, accountFiles: 100 }, usage: { bytes: 0, files: 0 }, remaining: { bytes: 10000000, files: 100 } });
      if (pathname === "/api/agent/usage") return json({ track1: { charged: 0, dailyGenerationLimit: 10, active: 0, activeJobLimit: 2, resetsAt: "2099-01-01T00:00:00Z" }, track2: { configured: false, state: "unconfigured", limits: { turns: 100, tokens: 10000, costNusd: 1000000, activeExecutions: 2, activeStreams: 2 }, used: { turns: 0, tokens: 0, costNusd: 0, activeExecutions: 0, activeStreams: 0 }, resetsAt: "2099-01-01T00:00:00Z" } });
      if (pathname.endsWith("/evidence")) return json({ items: revoked ? [] : [source], nextCursor: null });
      if (pathname.endsWith("/judgments")) return json({ items: [], nextCursor: null });
      if (pathname.endsWith("/mechanism-matrix")) return json({ projectId: "p1", items: [], nextCursor: null, evidenceSections: {} });
      if (pathname.includes("/verification")) {
        calls++;
        if (mode === "retry" && !retryFailed) { retryFailed = true; return route.fulfill({status:500,json:{detail:{code:"offline"}}}); }
        if (mode === "late" && calls === 1) { await new Promise<void>(done => { release = done; }); return json(check).catch(() => {}); }
        return json(generation ? null : check);
      }
      if (pathname.includes("/artifacts/")) return json(liveArtifact);
      if (pathname.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "" });
      if (pathname.includes("/skill-runs/")) return json(snapshot);
      unexpected.push(pathname); return route.fulfill({ status: 500, json: {} });
    });
    try {
      await page.goto(origin + "/research?project=p1&session=s1");
      await page.getByRole("button", { name: "查看成果", exact: true }).last().click();
      const toggle = page.getByRole("button", { name: "溯源与详情", exact: true });
      const notice = page.getByRole("button", { name: /超出实验预算.*查看核验提醒$/ });
      const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown");
      if (mode === "late") {
        await expect.poll(() => !!release).toBe(true);
        generation = 1; await toggle.click(); await page.getByRole("button", {name:"重新读取运行状态"}).click();
        await body.getByRole("heading", {name:"更新正文",exact:true}).waitFor();
        release!();
        await expect.poll(() => calls).toBeGreaterThanOrEqual(2);
      } else {
        if (mode === "retry") {
          await page.getByText("仅重试读取正文", {exact:true}).click();
        }
        await body.getByRole("heading", {name:"诊断正文",exact:true}).waitFor();
        if (mode !== "non-arrays") {
          await notice.click();
          expect(await page.getByRole("region", {name:"核验与历史版本"}).evaluate(node => node === document.activeElement)).toBe(true);
          if (mode === "dirty") expect(await page.locator(".wb-verification").textContent()).toContain("超出实验预算 × 5");
          if (transition) {
            expect(await page.locator(".wb-experiment-budget").textContent()).toContain("16 / 8");
            generation = 1;
            await page.getByRole("button", {name:"重新读取运行状态"}).click();
            await body.getByRole("heading", {name:mode === "null-ready" ? "诊断正文" : "更新正文",exact:true}).waitFor();
            await expect.poll(() => calls).toBeGreaterThanOrEqual(2);
            expect(await page.getByText("完整成稿", {exact:true}).count()).toBe(1);
          }
        }
      }
      if (transition || mode === "non-arrays") {
        expect(await page.getByRole("button", {name:/查看核验提醒$/}).count()).toBe(0);
        expect(await page.locator(".wb-experiment-budget").count()).toBe(0);
        expect(await page.locator(".wb-run-details").textContent()).not.toContain("建议优先缩减");
      }
      if (mode === "ime") {
        const target = page.getByRole("region", {name:"核验与历史版本"}), workspace = page.locator(".wb-agent-workspace");
        for (const variant of ["composing", "229", "prevented"]) {
          await target.evaluate((node, variant) => {
            const event = new KeyboardEvent("keydown", {key:"Escape",bubbles:true,cancelable:true,isComposing:variant === "composing",keyCode:variant === "229" ? 229 : 27});
            if (variant === "prevented") event.preventDefault(); node.dispatchEvent(event);
          }, variant);
          expect(await toggle.getAttribute("aria-expanded")).toBe("true");
          expect(await workspace.getAttribute("data-reader-open")).toBe("true");
        }
        await target.focus(); await page.keyboard.press("Escape");
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        expect(await toggle.evaluate(node => node === document.activeElement)).toBe(true);
        expect(await workspace.getAttribute("data-reader-open")).toBe("true");
        await page.keyboard.press("Escape");
        expect(await workspace.getAttribute("data-reader-open")).toBe(width === 390 ? "false" : "true");
      }
      const violations = await page.evaluate(() => (window as typeof window & {diagnosticsCsp:string[]}).diagnosticsCsp);
      const relevantErrors = mode === "retry" ? errors.filter(text => !/500/.test(text)) : errors;
      expect(relevantErrors).toEqual([]); expect(violations).toEqual([]); expect(unexpected).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      await page.screenshot({path:path.join(evidenceDir,`${width}-${mode}.png`)});
      results.push({width,theme,mode,calls,bodyReadable:true,oldBudgetCleared:transition,errors:relevantErrors,violations});
    } finally { release?.(); await context.close(); }
  }, 30_000);
});
