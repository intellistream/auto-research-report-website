// @vitest-environment jsdom
import { expect, it } from "vitest";
import { connectDirectoryControls } from "./directory-controls.js";

it("retains sample counts, evidence labels and raw records on repeated topic updates", async () => {
  const root = document.createElement("main");
  connectDirectoryControls(root);
  const line = count => `3 组各 ${count} 条，没有所有组共同的峰值时刻`;
  root.innerHTML = '<p id="fr-condition"></p><p class="rs-proof"><strong>输入高峰错开</strong></p><pre></pre>';
  const condition = root.querySelector("#fr-condition");
  const proof = root.querySelector(".rs-proof");
  const heading = proof.firstChild;
  const record = root.querySelector("pre");
  proof.append(line("1,024"));
  record.textContent = line(8);
  for (const count of [8, 16]) {
    condition.textContent = line(count);
    await Promise.resolve();
    expect(condition.textContent.match(/\d+/g)).toEqual(["3", String(count)]);
  }
  expect(proof.firstChild).toBe(heading);
  expect(proof.lastChild.data).toContain("1,024");
  expect(record.textContent).toBe(line(8));
});

it("keeps the active category and native input handling across studio view changes", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  connectDirectoryControls(root);
  const fields = '<div class="at-tools"><label>关键词<input type="search"></label></div>';
  try {
    root.innerHTML = '<div class="view">' + fields + '<div id="at-results"></div></div>';
    const input = root.querySelector("input");
    const results = root.querySelector("#at-results");
    input.oninput = () => {
      results.innerHTML = input.value ? "" : '<div class="at-panel"></div>';
    };
    await Promise.resolve();
    input.value = "x";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const status = () => root.querySelector('[role="status"]').textContent;
    const count = () => Number(status().match(/\d+/)?.[0]);
    expect(count()).toBe(0);
    const escape = isComposing => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing }));
    escape(true);
    expect(input.value).toBe("x");
    escape(false);
    expect(count()).toBe(1);
    expect(document.activeElement).toBe(input);

    root.innerHTML = '<div class="view"><button data-family aria-pressed="true">KV</button>' +
      fields + '<div id="at-offers"><div class="at-offer"></div></div></div>';
    await Promise.resolve();
    expect(root.querySelectorAll(".portal-clear")).toHaveLength(1);
    const next = root.querySelector("input");
    next.value = "query";
    next.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector(".portal-clear").click();
    expect(next.value).toBe("");
    expect(document.activeElement).toBe(next);
    expect(status()).toContain(root.querySelector("[data-family]").textContent);
    expect(count()).toBe(1);
  } finally {
    root.remove();
  }
});

it("retains the group directory's own count without announcing it twice", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  try {
    connectDirectoryControls(root);
    root.innerHTML = '<div class="view"><div class="at-tools"><label>关键词<input type="search"></label></div>' +
      '<p class="portal-status"><span role="status">2 个方向 · 4 个研究问题</span></p><div id="at-results"></div></div>';
    await Promise.resolve();
    root.querySelector("input").dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(root.querySelector('[role="status"]').textContent).toContain("4 个研究问题");
  } finally {
    root.remove();
  }
});

it("ignores empty comparisons and allows the next valid selection", () => {
  const root = document.createElement("main");
  connectDirectoryControls(root);
  root.innerHTML = '<button id="fx-compare">比较</button><div id="fx-main"><input id="fx-search"><select id="fx-factor"></select></div>';
  const compare = root.querySelector("#fx-compare"), choice = root.querySelector("#fx-factor");
  let rendered = 0;
  compare.onclick = () => { rendered++; };
  compare.click();
  expect(rendered).toBe(0);
  choice.add(new Option("任务数", "F1"));
  compare.click();
  expect(rendered).toBe(1);
  choice.replaceChildren();
  root.querySelector("#fx-main").hidden = true;
  root.querySelector("#fx-search").oninput = () => choice.add(new Option("任务数", "F1"));
  compare.click();
  expect(rendered).toBe(2);
});

it("blocks empty input limits in the whole recipe and individual source overrides", async () => {
  const {activate} = await import("./workspace-context.js");
  const {build} = await import("./recipe.js");
  const release = activate({studioSnapshot:{length_pair:{sources:{},views:{}}}});
  try {
    const root = document.createElement("div");
    build(root, "GSM8K");
    const button = root.querySelector('.builder [type="submit"]');
    const limits = root.querySelectorAll('[name="max_input_tokens"]');
    expect(limits).toHaveLength(2);
    for (const input of limits) {
      for (const [value,blocked] of [["0",true],["128",false]]) {
        input.value = value;
        input.dispatchEvent(new Event("input", {bubbles:true}));
        expect(button.disabled).toBe(blocked);
      }
    }
  } finally {
    release();
  }
});

it("locks the arrival plan without locking the user's opt-in", async () => {
  const {activate} = await import("./workspace-context.js");
  const {build, useSpec, forgetTrace} = await import("./recipe.js");
  const release = activate({Studio:{router:{go(){}}},studioSnapshot:{length_pair:{sources:{},views:{}}}});
  const root=document.createElement("div");
  document.body.append(root);
  try{
    const timeline=[[0,0,20],[500,0,55]];
    useSpec({mode:"pool_recipe",pool:"GSM8K",filters:{},count:2,max_new_tokens:128,seed:42,
      timing:"uniform",rate_rps:1,mix:{unit:"count",values:{GSM8K:2},timeline}},"",{timeline});
    build(root);
    const consent=root.querySelector(".share-slots");
    expect(consent.disabled).toBe(false);
    expect(consent.checked).toBe(false);
    consent.click();
    expect(consent.checked).toBe(true);
    expect(root.querySelector("#parts select").disabled).toBe(true);
    consent.click();
    expect(consent.checked).toBe(false);
  } finally {forgetTrace();release();root.remove();}
});

it("remembers switch-specific ports, keeps diagnostic mode and invalidates a stale command", async ()=>{
  const {launch}=await import("./launch.js");
  const root=document.createElement("div");
  document.body.append(root);
  const draw=(mod,arm,goal="success:100")=>{
    root.replaceChildren();
    launch(root,{steps:[{arm,mod}],recipe:{pool:"A+B",max_new_tokens:1,mix:{options:{B:{max_new_tokens:2}}}}},goal);
    root.querySelector('[data-mode="existing"]').click();
    return root.querySelector("form");
  };
  const first=draw("a","on");
  const port=first.elements.namedItem("port0");
  port.value="9211";port.dispatchEvent(new Event("input",{bubbles:true}));
  first.elements.namedItem("prefill").click();
  expect(draw("a","off").elements.namedItem("port0").value).toBe("8000");
  expect(draw("b","on").elements.namedItem("port0").value).toBe("8000");
  const again=draw("a","on","ttft:20");
  expect(again.elements.namedItem("port0").value).toBe("9211");
  expect(again.elements.namedItem("prefill").checked).toBe(true);
  again.elements.namedItem("model").value="test";
  await again.onsubmit(new Event("submit"));
  expect(again.querySelector(".launch-result").textContent).toMatch(/所有来源/);
  again.elements.namedItem("prefill").click();
  expect(again.querySelector(".launch-result").textContent).toBe("");
  root.remove();
});
