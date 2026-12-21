// @vitest-environment jsdom
import { expect, it } from "vitest";
import { connectDirectoryControls } from "./directory-controls.js";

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
    expect(status()).toContain("0 个匹配领域");
    const escape = isComposing => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing }));
    escape(true);
    expect(input.value).toBe("x");
    escape(false);
    expect(status()).toContain("1 个匹配领域");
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
    expect(status()).toContain("KV · 已显示 1 组负载");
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
